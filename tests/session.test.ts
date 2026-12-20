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
import { REPOSITORY, resolvePath } from "../scripts/workspace.ts";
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
  const portState = join(directory, "ports.json");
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
      globalSecrets?: string[];
      sandboxSecrets?: string[];
      changeNetworkDuringSetup?: boolean;
      legacy?: boolean;
      running?: boolean;
      runtimePort?: number;
    } = {},
  ) {
    writeFileSync(log, "");
    writeFileSync(portState, "[]");
    rmSync(changedNetwork, { force: true });
    const result = spawnSync(join(repository, "sandbox.sh"), [command, ...args], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        TEST_LOG: log,
        TEST_PORT_STATE: portState,
        TEST_RUNNING: options.running ? "1" : "",
        TEST_RUNTIME_PORT: String(options.runtimePort ?? ""),
        TEST_NAME: name,
        TEST_PROJECT: project,
        TEST_AUTH: auth,
        ...(options.changeNetwork || options.changeNetworkDuringSetup
          ? { NODE_OPTIONS: `--import=${preload}`, TEST_NETWORK_CHANGE: changedNetwork }
          : {}),
        TEST_NETWORK_CHANGE_DURING_SETUP: options.changeNetworkDuringSetup ? changedNetwork : "",
        TEST_LEGACY: options.legacy ? "1" : "",
        TEST_UNREGISTERED: options.unregistered ? "1" : "",
        TEST_FAIL_GUEST: options.failGuest ? "1" : "",
        TEST_HOST_PROXY: options.hostProxy ?? "direct",
        TEST_CHANGED_MOUNTS: options.changedMounts ? "1" : "",
        TEST_CHANGED_POLICY: options.changedPolicy ? "1" : "",
        TEST_GLOBAL_SECRETS: (options.globalSecrets ?? ["openai"]).join("\n"),
        TEST_SANDBOX_SECRETS: (options.sandboxSecrets ?? []).join("\n"),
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

test("起動中の共通 VM のポートを Mac のループバックに公開・解除できる", (t) => {
  const { cli, name } = createCliFixture(t);
  for (const port of ["5173", "8080"]) {
    const published = cli("oauth · openai", "publish", [port], { running: true });
    assert.equal(published.result.status, 0, published.result.stderr);
    assert.ok(
      published.calls.some(
        (call) =>
          JSON.stringify(call) ===
          JSON.stringify(["port", "publish", name, `127.0.0.1:${port}:${port}/tcp4`]),
      ),
    );
    assert.match(published.result.stdout, new RegExp(`http://127\\.0\\.0\\.1:${port}`));

    const released = cli("oauth · openai", "unpublish", [port]);
    assert.equal(released.result.status, 0, released.result.stderr);
    assert.ok(
      released.calls.some(
        (call) =>
          JSON.stringify(call) ===
          JSON.stringify(["port", "unpublish", name, `127.0.0.1:${port}:${port}/tcp4`]),
      ),
    );
  }
});

test("停止中の公開と不正なポート指定を拒否する", (t) => {
  const { cli } = createCliFixture(t);
  const stopped = cli("oauth · openai", "publish", ["5173"]);
  assert.equal(stopped.result.status, 1);
  assert.match(stopped.result.stderr, /must be running/);
  assert.ok(!stopped.calls.some((call) => call[0] === "port"));
  for (const command of ["publish", "unpublish"]) {
    for (const arguments_ of [[], ["0"], ["65536"], ["0.0.0.0:5173"], ["5173", "8080"]]) {
      const denied = cli("oauth · openai", command, arguments_, { running: true });
      assert.equal(denied.result.status, 1);
      assert.deepEqual(denied.calls, []);
    }
  }
});

test("run と resume の終了時に利用者が追加した公開ポートも解除する", (t) => {
  const { cli, name } = createCliFixture(t);
  for (const command of ["run", "resume"]) {
    const { result, calls } = cli("oauth · openai", command, ["--port", "3000"], {
      runtimePort: 5173,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(
      calls.some(
        (call) =>
          call[0] === "port" &&
          call[1] === "unpublish" &&
          call.includes("127.0.0.1:5173:5173/tcp4"),
      ),
    );
    assert.deepEqual(calls.at(-1), ["stop", name]);
  }
});

test("OAuth 未設定時の起動を拒否し、セッション終了時やネットワーク変更時にポートを解除して VM を停止する", (t) => {
  const { cli, name, project } = createCliFixture(t);
  const denied = cli("none", "run", ["--port", "3000"]);
  assert.equal(denied.result.status, 1);
  assert.match(denied.result.stderr, /OAuth is required/);
  assert.ok(!denied.calls.some((call) => call[0] === "run" || call[1] === "publish"));

  for (const command of ["run", "resume"]) {
    const { result, calls } = cli("oauth · openai", command, ["--port", "3000", "--port", "3000"]);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(!calls.some((call) => call[0] === "exec"));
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

test("共通 VM に限定した GitHub 認証を利用して起動・再開できる", (t) => {
  const { cli } = createCliFixture(t);
  for (const command of ["run", "resume"]) {
    const { result, calls } = cli("oauth · openai", command, [], {
      sandboxSecrets: ["github"],
    });
    assert.equal(result.status, 0, result.stderr);
    assert.ok(calls.some((call) => call[0] === "run"));
    assert.ok(!calls.some((call) => call.includes("bridge")));
    const setup = calls.findIndex(
      (call) => call[0] === "exec" && call.some((arg) => arg.includes("gh auth setup-git")),
    );
    assert.ok(setup >= 0 && setup < calls.findIndex((call) => call[0] === "run"));
    assert.ok(calls[setup].some((arg) => arg.includes("git@github.com: git@github.com:")));
    assert.ok(
      calls[setup].some((arg) => arg.includes("ssh://git@github.com/ ssh://git@github.com/")),
    );
  }
});

test("グローバル GitHub 認証と共通 VM の管理外認証を拒否する", (t) => {
  const { cli } = createCliFixture(t);
  const cases = [
    { globalSecrets: ["openai", "github"] },
    { sandboxSecrets: ["github", "anthropic"] },
  ];
  for (const options of cases) {
    const { result, calls } = cli("oauth · openai", "run", [], options);
    assert.equal(result.status, 1, result.stderr);
    assert.ok(!calls.some((call) => call[0] === "run"));
  }
});

test("旧 Git 管理コマンドは受け付けず VM を操作しない", (t) => {
  const { cli } = createCliFixture(t);
  for (const command of ["git-allow", "git-revoke", "git-list"]) {
    const { result, calls } = cli(
      "oauth · openai",
      command,
      command === "git-list" ? [] : ["owner/repo"],
    );
    assert.equal(result.status, 1);
    assert.deepEqual(calls, []);
  }
});

test("登録済み専用プロファイルのリセットには明示的な確認を要求する", (t) => {
  const { cli, name, recordPath, project } = createCliFixture(t);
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
    "publish",
    "unpublish",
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
        command === "reset"
          ? ["--yes"]
          : ["publish", "unpublish"].includes(command)
            ? ["5173"]
            : [],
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
          ...(command === "stop" ? [["port", "ls", name, "--json"]] : []),
          [command === "status" ? "inspect" : "stop", name],
        ]);
      }
    }
  } finally {
    closeSync(lock);
  }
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

test("GitHub 認証の設定失敗や設定中のネットワーク変更でも VM を停止する", (t) => {
  const { cli, name } = createCliFixture(t);
  for (const command of ["run", "resume"]) {
    for (const { options, error } of [
      { options: { failGuest: true }, error: /GitHub CLI setup failed/ },
      { options: { changeNetworkDuringSetup: true }, error: /Host network changed/ },
    ]) {
      const started = performance.now();
      const { result, calls } = cli("oauth · openai", command, ["--port", "3000"], {
        sandboxSecrets: ["github"],
        ...options,
      });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, error);
      assert.ok(!calls.some((call) => call[0] === "run"));
      assert.ok(calls.some((call) => call[1] === "unpublish"));
      assert.deepEqual(calls.at(-1), ["stop", name]);
      assert.ok(performance.now() - started < 6000, "setup child must exit promptly");
    }
  }
});

test("旧構成のファイルや VM に触れず、固定 workspace を準備する", (t) => {
  const { cli, recordPath, project } = createCliFixture(t);
  const oldPath = join(dirname(project), "projects");
  renameSync(project, oldPath);
  writeFileSync(join(oldPath, "file"), "keep");
  rmSync(recordPath);
  const legacyName = "agent-" + "a".repeat(32);
  const legacyRecord = join(dirname(recordPath), legacyName + ".json");
  const legacy = JSON.stringify({ id: "legacy-id", project: oldPath, gitRepository: "old/repo" });
  writeFileSync(legacyRecord, legacy);
  const { result, calls } = cli("oauth · openai", "prepare", [], {
    legacy: true,
    unregistered: true,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(oldPath, "file"), "utf8"), "keep");
  assert.equal(readFileSync(legacyRecord, "utf8"), legacy);
  assert.ok(existsSync(project));
  assert.ok(!existsSync(join(project, "file")));
  assert.ok(!calls.some((call) => call.includes(legacyName)));
});

test("workspace 内の Git 設定が共有範囲外の作業ツリーを指す場合は起動を拒否する", (t) => {
  const { cli, project } = createCliFixture(t);
  mkdirSync(join(project, ".git"));
  writeFileSync(join(project, ".git", "config"), `[core]\n\tworktree = ${dirname(project)}\n`);
  const { result, calls } = cli("oauth · openai", "run");
  assert.equal(result.status, 1);
  assert.match(result.stderr, /outside the workspace/);
  assert.ok(!calls.some((call) => call[0] === "run"));
});
