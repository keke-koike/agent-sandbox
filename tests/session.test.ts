import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  cpSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { localNetworks } from "../scripts/network.ts";
import { profileName, REPOSITORY, resolvePath } from "../scripts/project.ts";
import { PRIVATE_NETWORKS } from "../scripts/sbx.ts";
import { git } from "./fixtures/git.ts";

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
    options: {
      changeNetwork?: boolean;
      unregistered?: boolean;
      failGuest?: boolean;
      hostProxy?: string;
      changedMounts?: boolean;
      changedPolicy?: boolean;
      failBridge?: boolean;
      disconnectBridge?: boolean;
      changeNetworkDuringBridge?: boolean;
      changeNetworkDuringInstall?: boolean;
    } = {},
  ) {
    writeFileSync(log, "");
    rmSync(changedNetwork, { force: true });
    const result = spawnSync(join(repository, "sandbox.sh"), [command, project, ...args], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        TEST_LOG: log,
        TEST_NAME: name,
        TEST_PROJECT: project,
        TEST_AUTH: auth,
        ...(options.changeNetwork ||
        options.changeNetworkDuringBridge ||
        options.changeNetworkDuringInstall
          ? { NODE_OPTIONS: `--import=${preload}`, TEST_NETWORK_CHANGE: changedNetwork }
          : {}),
        TEST_FAIL_BRIDGE: options.failBridge ? "1" : "",
        TEST_DISCONNECT_BRIDGE: options.disconnectBridge ? "1" : "",
        TEST_NETWORK_CHANGE_DURING_BRIDGE: options.changeNetworkDuringBridge ? changedNetwork : "",
        TEST_NETWORK_CHANGE_DURING_INSTALL: options.changeNetworkDuringInstall
          ? changedNetwork
          : "",
        TEST_UNREGISTERED: options.unregistered ? "1" : "",
        TEST_FAIL_GUEST: options.failGuest ? "1" : "",
        TEST_HOST_PROXY: options.hostProxy ?? "direct",
        TEST_CHANGED_MOUNTS: options.changedMounts ? "1" : "",
        TEST_CHANGED_POLICY: options.changedPolicy ? "1" : "",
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

test("登録済み専用プロファイルのリセットには明示的な確認を要求する", (t) => {
  const { cli, name, recordPath } = createCliFixture(t);

  const denied = cli("oauth · openai", "reset");
  assert.equal(denied.result.status, 1);
  assert.match(denied.result.stderr, /Reset requires --yes/);
  assert.deepEqual(denied.calls, []);
  assert.ok(existsSync(recordPath));

  const reset = cli("oauth · openai", "reset", ["--yes"]);
  assert.equal(reset.result.status, 0, reset.result.stderr);
  assert.deepEqual(reset.calls.at(-1), ["rm", "--force", name]);
  assert.ok(!existsSync(recordPath));
});

test("登録情報のプロジェクトパスまたは識別子が一致しない場合は全ての管理操作を拒否する", (t) => {
  const { cli, recordPath, name } = createCliFixture(t);
  const record = JSON.parse(readFileSync(recordPath, "utf8"));
  const cases = [
    { registered: { ...record, id: "different-sandbox-id" }, error: /Sandbox identity changed/ },
    {
      registered: { ...record, project: "/different-project" },
      error: /Registered project path differs/,
    },
  ];
  const commands = [
    "prepare",
    "run",
    "resume",
    "status",
    "stop",
    "reset",
    "refresh-network",
    "cache-clear",
  ];

  for (const { registered, error } of cases) {
    writeFileSync(recordPath, JSON.stringify(registered));
    for (const command of commands) {
      const { result, calls } = cli(
        "oauth · openai",
        command,
        command === "reset" ? ["--yes"] : [],
      );
      assert.equal(result.status, 1, command);
      assert.match(result.stderr, error, command);
      assert.ok(
        !calls.some((call) => ["run", "create", "exec", "port", "rm", "stop"].includes(call[0])),
        command,
      );
      const inspections = calls.filter((call) => call[0] === "inspect");
      assert.deepEqual(
        inspections,
        registered.id !== record.id ? [["inspect", name, "--format", "json"]] : [],
      );
      assert.ok(existsSync(recordPath), command);
    }
  }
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

test("管理操作はホスト設定・共有範囲・通信ポリシーの違反を検出した時点で中止する", (t) => {
  const { cli } = createCliFixture(t);
  const cases = [
    { options: { hostProxy: "system" }, error: /upstream proxy/ },
    { options: { changedMounts: true }, error: /configuration differs/ },
    { options: { changedPolicy: true }, error: /policy changed/ },
  ];

  for (const command of ["run", "resume", "prepare", "cache-clear"]) {
    for (const { options, error } of cases) {
      const { result, calls } = cli("oauth · openai", command, [], options);
      assert.equal(result.status, 1);
      assert.match(result.stderr, error);
      assert.ok(!calls.some((call) => ["run", "create", "exec", "port"].includes(call[0])));
    }
  }

  for (const { options, error } of cases) {
    const { result, calls } = cli("oauth · openai", "refresh-network", [], options);
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.ok(!calls.some((call) => call[0] === "create"));
    assert.ok(!calls.some((call) => call[0] === "policy" && call[1] === "deny"));
  }
});

test("管理ロック保持中かつホスト設定に問題がある場合でも専用プロファイルを照会・停止できる", (t) => {
  const { cli, name, recordPath } = createCliFixture(t);
  // 別の管理操作が実行中の状態を再現するため、CLI と同じファイル記述のロックを保持する。
  const lock = openSync(join(dirname(recordPath), "lock"), "a", 0o600);
  try {
    execFileSync("/usr/bin/lockf", ["3"], { stdio: ["inherit", "inherit", "inherit", lock] });
    for (const hostProxy of ["direct", "system"]) {
      for (const command of ["status", "stop"]) {
        const { result, calls } = cli("oauth · openai", command, [], { hostProxy });
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(calls, [
          ["inspect", name, "--format", "json"],
          [command === "status" ? "inspect" : "stop", name],
        ]);
      }
    }
  } finally {
    closeSync(lock);
  }
});

test("Git 代行役のリポジトリは origin から登録し、ゲストによる URL 変更で切り替わらない", (t) => {
  const { cli, recordPath, project } = createCliFixture(t);
  git(project, "init", "--template=");
  git(project, "remote", "add", "origin", "ssh://other.example/repo");
  const invalid = cli("oauth · openai", "prepare", ["--git"]);
  assert.equal(invalid.result.status, 1);
  assert.match(invalid.result.stderr, /GitHub push URL/);
  git(project, "remote", "set-url", "origin", "https://github.com/other/fetch-only.git");
  git(project, "remote", "set-url", "--push", "origin", "https://github.com/keke-koike/hello.git");
  const registered = cli("oauth · openai", "prepare", ["--git"]);
  assert.equal(registered.result.status, 0, registered.result.stderr);
  assert.equal(JSON.parse(readFileSync(recordPath, "utf8")).gitRepository, "keke-koike/hello");
  git(project, "remote", "set-url", "--push", "origin", "git@github.com:other/repo.git");
  const changed = cli("oauth · openai", "prepare", ["--git"]);
  assert.equal(changed.result.status, 1);
  assert.match(changed.result.stderr, /Origin differs/);
  const enabledRun = cli("oauth · openai", "run");
  assert.equal(enabledRun.result.status, 0, enabledRun.result.stderr);
  assert.ok(enabledRun.calls.some((call) => call[0] === "exec" && call.includes("bridge")));
  assert.ok(
    enabledRun.calls.some(
      (call) => call[0] === "run" && call.some((arg) => arg.startsWith("SANDBOX_GIT_SOCKET=")),
    ),
  );
  assert.equal(JSON.parse(readFileSync(recordPath, "utf8")).gitRepository, "keke-koike/hello");
  const resumed = cli("oauth · openai", "resume");
  assert.equal(resumed.result.status, 0, resumed.result.stderr);
  function socketEnvironment(calls: string[][]) {
    return calls
      .find((call) => call[0] === "run")
      ?.find((arg) => arg.startsWith("SANDBOX_GIT_SOCKET="));
  }
  assert.ok(socketEnvironment(resumed.calls));
  assert.notEqual(socketEnvironment(resumed.calls), socketEnvironment(enabledRun.calls));
  const disabled = cli("oauth · openai", "prepare", ["--no-git"]);
  assert.equal(disabled.result.status, 0, disabled.result.stderr);
  assert.equal(JSON.parse(readFileSync(recordPath, "utf8")).gitRepository, undefined);
  const disabledRun = cli("oauth · openai", "run");
  assert.equal(disabledRun.result.status, 0, disabledRun.result.stderr);
  assert.ok(!disabledRun.calls.some((call) => call[0] === "exec" && call.includes("bridge")));
});

test("Git 代行役の起動失敗・切断・起動中のネットワーク変更でも VM を停止する", (t) => {
  const { cli, name, recordPath } = createCliFixture(t);
  const record = JSON.parse(readFileSync(recordPath, "utf8"));
  writeFileSync(recordPath, JSON.stringify({ ...record, gitRepository: "keke-koike/hello" }));
  for (const { options, error, launchesCodex } of [
    {
      options: { failBridge: true },
      error: /Git delegation failed to start/,
      launchesCodex: false,
    },
    {
      options: { disconnectBridge: true },
      error: /Git delegation (ended|disconnected)/,
      launchesCodex: true,
    },
    {
      options: { changeNetworkDuringBridge: true },
      error: /Host network changed/,
      launchesCodex: false,
    },
    {
      options: { changeNetworkDuringInstall: true },
      error: /Host network changed/,
      launchesCodex: false,
    },
  ]) {
    const { result, calls } = cli("oauth · openai", "run", ["--port", "3000"], options);
    assert.equal(result.status, 1);
    assert.match(result.stderr, error);
    assert.equal(
      calls.some((call) => call[0] === "run"),
      launchesCodex,
    );
    assert.ok(calls.some((call) => call[1] === "unpublish"));
    assert.deepEqual(calls.at(-1), ["stop", name]);
  }
});
