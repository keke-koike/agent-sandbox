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
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { localNetworks } from "../scripts/network.ts";
import { REPOSITORY, resolvePath } from "../scripts/project.ts";
import { PRIVATE_NETWORKS } from "../scripts/sbx.ts";

/**
 * 管理リポジトリと sbx のスタブを一時ディレクトリに用意して、実際の CLI を検証できるようにする。
 */
function createCliFixture(t: TestContext) {
  const directory = resolvePath(mkdtempSync(join(tmpdir(), "agent-session-test-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const repository = join(directory, "management");
  const project = join(repository, "workspace");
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
  const name = "agent-workspace";
  const policy = { rules: [] };
  const recordPath = join(repository, ".profiles", `${name}.json`);
  writeFileSync(
    recordPath,
    JSON.stringify({ id: "fixture-id", workspace: project, networks: localNetworks(), policy }),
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
      legacy?: "running" | "mismatch" | "stop-failure" | "stop-noop";
    } = {},
  ) {
    writeFileSync(log, "");
    rmSync(changedNetwork, { force: true });
    const result = spawnSync(join(repository, "sandbox.sh"), [command, ...args], {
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
        TEST_LEGACY: options.legacy ?? "",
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
  const { cli, name, project } = createCliFixture(t);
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
      [
        "run",
        "--name",
        name,
        "--workdir",
        project,
        ...(command === "resume" ? ["--", "resume"] : []),
      ],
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
  const { cli, name, recordPath, project } = createCliFixture(t);
  const listPath = join(dirname(recordPath), "git-repositories.json");
  writeFileSync(listPath, JSON.stringify(["owner/repo"]));
  writeFileSync(join(project, "file"), "keep");

  const denied = cli("oauth · openai", "reset");
  assert.equal(denied.result.status, 1);
  assert.match(denied.result.stderr, /Reset requires --yes/);
  assert.deepEqual(denied.calls, []);
  assert.ok(existsSync(recordPath));

  const reset = cli("oauth · openai", "reset", ["--yes"]);
  assert.equal(reset.result.status, 0, reset.result.stderr);
  assert.deepEqual(reset.calls.at(-1), ["rm", "--force", name]);
  assert.ok(!existsSync(recordPath));
  assert.equal(readFileSync(join(project, "file"), "utf8"), "keep");
  assert.deepEqual(JSON.parse(readFileSync(listPath, "utf8")), ["owner/repo"]);
});

test("登録情報のプロジェクトパスまたは識別子が一致しない場合は全ての管理操作を拒否する", (t) => {
  const { cli, recordPath, name } = createCliFixture(t);
  const record = JSON.parse(readFileSync(recordPath, "utf8"));
  const cases = [
    { registered: { ...record, id: "different-sandbox-id" }, error: /Sandbox identity changed/ },
    {
      registered: { ...record, workspace: "/different-workspace" },
      error: /Registered workspace path differs/,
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
    workspace: project,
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

test("Git 許可先は独立して登録・表示・解除され、旧許可先は自動登録しない", (t) => {
  const { cli, recordPath } = createCliFixture(t);
  const listPath = join(dirname(recordPath), "git-repositories.json");
  writeFileSync(
    join(dirname(recordPath), "agent-" + "a".repeat(32) + ".json"),
    JSON.stringify({ id: "old-id", project: "/old", gitRepository: "old/repo" }),
  );
  const empty = cli("oauth · openai", "git-list");
  assert.equal(empty.result.status, 0, empty.result.stderr);
  assert.match(empty.result.stdout, /Legacy.*old\/repo/i);
  assert.ok(!cli("oauth · openai", "run").calls.some((call) => call.includes("bridge")));
  assert.equal(
    cli("oauth · openai", "git-allow", ["https://github.com/owner/repo"]).result.status,
    1,
  );
  for (const repo of ["Owner/One", "owner/one", "owner/two"]) {
    const added = cli("oauth · openai", "git-allow", [repo]);
    assert.equal(added.result.status, 0, added.result.stderr);
    assert.deepEqual(added.calls, []);
  }
  assert.deepEqual(JSON.parse(readFileSync(listPath, "utf8")), ["owner/one", "owner/two"]);
  assert.match(cli("oauth · openai", "git-list").result.stdout, /owner\/one/);
  assert.equal(cli("oauth · openai", "git-allow", ["old/repo"]).result.status, 0);
  const registeredLegacy = cli("oauth · openai", "git-list").result.stdout;
  assert.match(registeredLegacy, /Allowed: old\/repo/);
  assert.doesNotMatch(registeredLegacy, /Legacy \(not allowed\): old\/repo/);
  assert.equal(cli("oauth · openai", "git-revoke", ["old/repo"]).result.status, 0);
  for (const command of ["run", "resume"]) {
    const enabled = cli("oauth · openai", command);
    assert.equal(enabled.result.status, 0, enabled.result.stderr);
    assert.ok(enabled.calls.some((call) => call.includes("bridge")));
  }
  for (const repo of ["owner/one", "owner/two"]) {
    assert.equal(cli("oauth · openai", "git-revoke", [repo]).result.status, 0);
  }
  assert.deepEqual(JSON.parse(readFileSync(listPath, "utf8")), []);
  assert.ok(!cli("oauth · openai", "run").calls.some((call) => call.includes("bridge")));
});

test("管理操作では任意のプロジェクトパスを受け付けない", (t) => {
  const { cli } = createCliFixture(t);
  for (const command of [
    "prepare",
    "run",
    "resume",
    "status",
    "stop",
    "reset",
    "refresh-network",
    "cache-clear",
  ]) {
    const { result, calls } = cli("oauth · openai", command, [
      "/other",
      ...(command === "reset" ? ["--yes"] : []),
    ]);
    assert.equal(result.status, 1);
    assert.deepEqual(calls, []);
  }
});

test("Git 代行役の起動失敗・切断・起動中のネットワーク変更でも VM を停止する", (t) => {
  const { cli, name, recordPath } = createCliFixture(t);
  writeFileSync(
    join(dirname(recordPath), "git-repositories.json"),
    JSON.stringify(["keke-koike/hello"]),
  );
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

test("旧 VM を停止してから projects を workspace に移行し、旧登録情報を保持する", (t) => {
  const { cli, recordPath, project } = createCliFixture(t);
  const oldPath = join(dirname(project), "projects");
  renameSync(project, oldPath);
  writeFileSync(join(oldPath, "file"), "keep");
  rmSync(recordPath);
  const legacyName = "agent-" + "a".repeat(32);
  const legacyRecord = join(dirname(recordPath), legacyName + ".json");
  writeFileSync(
    legacyRecord,
    JSON.stringify({ id: "legacy-id", project: oldPath, gitRepository: "old/repo" }),
  );
  for (const legacy of ["mismatch", "stop-failure", "stop-noop"] as const) {
    const { result, calls } = cli("oauth · openai", "prepare", [], { legacy, unregistered: true });
    assert.equal(result.status, 1);
    assert.equal(readFileSync(join(oldPath, "file"), "utf8"), "keep");
    assert.equal(existsSync(project), false);
    assert.ok(!calls.some((call) => call[0] === "create" || call[0] === "rm"));
  }
  const { result, calls } = cli("oauth · openai", "prepare", [], {
    legacy: "running",
    unregistered: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(project, "file"), "utf8"), "keep");
  assert.equal(existsSync(oldPath), false);
  assert.equal(existsSync(legacyRecord), true);
  const stopped = calls.findIndex((call) => call[0] === "stop" && call[1] === legacyName);
  const created = calls.findIndex((call) => call[0] === "create");
  assert.ok(stopped >= 0 && created > stopped);
  assert.ok(!calls.some((call) => call[0] === "rm"));
});

test("既存の移行先とパス参照を保護し、移行済み workspace を再利用する", (t) => {
  const { cli, recordPath, project } = createCliFixture(t);
  const oldPath = join(dirname(project), "projects");
  mkdirSync(oldPath);
  writeFileSync(join(oldPath, "file"), "old");
  writeFileSync(join(project, "file"), "current");
  rmSync(recordPath);
  const prepare = () => cli("oauth · openai", "prepare", [], { unregistered: true });
  assert.equal(prepare().result.status, 1);
  assert.equal(readFileSync(join(oldPath, "file"), "utf8"), "old");
  assert.equal(readFileSync(join(project, "file"), "utf8"), "current");
  rmSync(join(project, "file"));
  symlinkSync(join(oldPath, "file"), join(oldPath, "absolute"));
  assert.equal(prepare().result.status, 1);
  assert.equal(readFileSync(join(oldPath, "file"), "utf8"), "old");
  rmSync(join(oldPath, "absolute"));
  mkdirSync(join(oldPath, "git-data"));
  writeFileSync(join(oldPath, ".git"), "gitdir: " + join(oldPath, "git-data") + "\n");
  assert.equal(prepare().result.status, 1);
  assert.equal(existsSync(join(oldPath, ".git")), true);
  rmSync(join(oldPath, ".git"));
  mkdirSync(join(oldPath, ".git"));
  writeFileSync(join(oldPath, ".git", "config"), `[core]\n\tworktree = ${oldPath}\n`);
  assert.equal(prepare().result.status, 1);
  assert.equal(existsSync(join(oldPath, ".git", "config")), true);
  rmSync(join(oldPath, ".git", "config"));
  symlinkSync("file", join(oldPath, "relative"));
  const migrated = prepare();
  assert.equal(migrated.result.status, 0, migrated.result.stderr);
  assert.equal(readFileSync(join(project, "relative"), "utf8"), "old");
  assert.equal(existsSync(oldPath), false);
  const again = cli("oauth · openai", "prepare");
  assert.equal(again.result.status, 0, again.result.stderr);
  assert.equal(readFileSync(join(project, "file"), "utf8"), "old");
});
