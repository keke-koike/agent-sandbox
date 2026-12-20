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
import { localNetworks } from "../scripts/sandbox/network.ts";
import { REPOSITORY, resolvePath } from "../scripts/sandbox/workspace.ts";
import { PRIVATE_NETWORKS } from "../scripts/sandbox/sbx.ts";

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
  const state = join(directory, "state.json");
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
      changeNetworkDuringMcpAdd?: boolean;
      legacy?: boolean;
      previewPorts?: number[];
      failMcp?: "add" | "load" | "unload";
      failUnpublish?: number;
      failRun?: boolean;
      replaceVm?: boolean;
      changeNetworkDuringPublish?: boolean;
      stopDuringPublish?: boolean;
    } = {},
  ) {
    writeFileSync(log, "");
    writeFileSync(
      state,
      JSON.stringify({
        id: "fixture-id",
        status: "stopped",
        registry: {},
        loaded: [],
        ports: [],
        nextPort: 49153,
      }),
    );
    rmSync(changedNetwork, { force: true });
    const result = spawnSync(join(repository, "sandbox.sh"), [command, ...args], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        TEST_LOG: log,
        TEST_STATE: state,
        TEST_PREVIEW_PORTS: JSON.stringify(options.previewPorts ?? []),
        TEST_FAIL_MCP: options.failMcp ?? "",
        TEST_FAIL_UNPUBLISH: String(options.failUnpublish ?? ""),
        TEST_FAIL_RUN: options.failRun ? "1" : "",
        TEST_REPLACE_VM: options.replaceVm ? "1" : "",
        TEST_CHANGE_DURING_PUBLISH: options.changeNetworkDuringPublish ? "1" : "",
        TEST_STOP_DURING_PUBLISH: options.stopDuringPublish ? "1" : "",
        TEST_NAME: name,
        TEST_PROJECT: project,
        TEST_AUTH: auth,
        ...(options.changeNetwork ||
        options.changeNetworkDuringSetup ||
        options.changeNetworkDuringMcpAdd ||
        options.changeNetworkDuringPublish
          ? { NODE_OPTIONS: `--import=${preload}`, TEST_NETWORK_CHANGE: changedNetwork }
          : {}),
        TEST_NETWORK_CHANGE_DURING_SETUP: options.changeNetworkDuringSetup ? changedNetwork : "",
        TEST_NETWORK_CHANGE_DURING_MCP_ADD: options.changeNetworkDuringMcpAdd ? changedNetwork : "",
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
    return { result, calls, state: JSON.parse(readFileSync(state, "utf8")) };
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
    assert.ok(!calls.some((call) => call[0] === "exec"));
    const relevant = calls.filter(
      (call) => call[0] === "run" || (call[0] === "port" && call[1] !== "ls"),
    );
    assert.deepEqual(relevant, [
      ["port", "publish", name, "127.0.0.1:3000:3000/tcp4", "--json"],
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

test("runとresumeで専用MCP Toolを公開し固定・動的ポートを終了時に解除する", (t) => {
  const { cli, name } = createCliFixture(t);
  for (const command of ["run", "resume"]) {
    const { result, calls, state } = cli("oauth · openai", command, ["--port", "3000"], {
      previewPorts: [3000, 5173, 5173, 8080],
    });
    assert.equal(result.status, 0, result.stderr);
    assert.match(
      result.stdout,
      /http:\/\/127\.0\.0\.1:3000\/\nhttp:\/\/127\.0\.0\.1:49153\/\nhttp:\/\/127\.0\.0\.1:49153\/\nhttp:\/\/127\.0\.0\.1:49154\//,
    );
    const add = calls.find((call) => call[0] === "mcp" && call[1] === "add");
    assert.ok(add);
    const mcpName = add[2];
    assert.match(mcpName, /^agent-preview-/);
    assert.equal(add[3], "--url");
    assert.match(add[4], /^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    assert.equal(add[5], "--header");
    assert.match(add[6], /^x-agent-preview-token: [a-f0-9]{64}$/);
    assert.deepEqual(add.slice(7), ["--sandbox-identity-headers", "--skip-auth"]);
    const load = calls.findIndex((call) => call[0] === "mcp" && call[1] === "load");
    const run = calls.findIndex((call) => call[0] === "run");
    const unload = calls.findIndex((call) => call[0] === "mcp" && call[1] === "unload");
    const remove = calls.findIndex((call) => call[0] === "mcp" && call[1] === "rm");
    const unpublish = calls.findIndex((call) => call[0] === "port" && call[1] === "unpublish");
    assert.ok(load < run && run < unload && unload < remove && remove < unpublish);
    assert.deepEqual(calls[load], ["mcp", "load", mcpName, "--sandbox", name]);
    assert.deepEqual(calls[unload], ["mcp", "unload", mcpName, "--sandbox", name]);
    assert.deepEqual(calls[remove], ["mcp", "rm", "--force", mcpName]);
    assert.equal(calls.filter((call) => call[1] === "publish").length, 3);
    assert.deepEqual(state.ports, []);
    assert.deepEqual(state.loaded, []);
    assert.deepEqual(state.registry, {});
    assert.equal(state.status, "stopped");
  }
});

test("MCPやセッションの失敗時にも登録・ポート・VMの後始末を試行する", (t) => {
  const { cli, name } = createCliFixture(t);
  for (const options of [
    { failMcp: "add" as const },
    { failMcp: "load" as const },
    { failMcp: "unload" as const },
    { failRun: true },
    { failUnpublish: 3000 },
    { changeNetwork: true, previewPorts: [5173] },
  ]) {
    const { result, calls, state } = cli("oauth · openai", "run", ["--port", "3000"], options);
    assert.equal(result.status, 1, result.stdout);
    if ("failMcp" in options && options.failMcp === "add") {
      const add = calls.find((call) => call[0] === "mcp" && call[1] === "add")!;
      const token = add[6].split(": ")[1];
      assert.ok(!result.stderr.includes(token), "MCP registration error must not reveal its token");
    }
    assert.ok(calls.some((call) => call[0] === "mcp" && call[1] === "rm"));
    assert.deepEqual(calls.at(-1), ["stop", name]);
    assert.equal(state.status, "stopped");
    assert.deepEqual(state.registry, {});
    if (!("failUnpublish" in options)) {
      assert.deepEqual(state.ports, []);
    }
    if (!("failMcp" in options) || options.failMcp !== "unload") {
      assert.deepEqual(state.loaded, []);
    }
  }
  const replacement = cli("oauth · openai", "run", ["--port", "3000"], { replaceVm: true });
  assert.equal(replacement.result.status, 1);
  assert.match(replacement.result.stderr, /identity changed|cleanup/i);
  const afterRun = replacement.calls.slice(
    replacement.calls.findIndex((call) => call[0] === "run") + 1,
  );
  assert.ok(
    !afterRun.some((call) => call[0] === "stop" || call[1] === "unpublish" || call[1] === "unload"),
  );
});

test("動的公開が遅延してもネットワーク変更で速やかに停止し後始末する", (t) => {
  const { cli, name } = createCliFixture(t);
  const started = performance.now();
  const { result, calls, state } = cli("oauth · openai", "run", [], {
    previewPorts: [5173],
    changeNetworkDuringPublish: true,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Host network changed/);
  assert.ok(
    performance.now() - started < 6000,
    "network monitor must not wait for the slow publish",
  );
  assert.deepEqual(calls.at(-1), ["stop", name]);
  assert.deepEqual(state.ports, []);
  assert.deepEqual(state.loaded, []);
});

test("MCP登録が遅延してもネットワーク変更で中断し後始末する", (t) => {
  const { cli, name } = createCliFixture(t);
  const started = performance.now();
  const { result, calls, state } = cli("oauth · openai", "run", ["--port", "3000"], {
    changeNetworkDuringMcpAdd: true,
  });
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /Host network changed/);
  assert.ok(performance.now() - started < 6000, "registration must be cancelled promptly");
  assert.ok(!calls.some((call) => call[0] === "run"));
  assert.deepEqual(calls.at(-1), ["stop", name]);
  assert.deepEqual(state.registry, {});
  assert.deepEqual(state.loaded, []);
  assert.deepEqual(state.ports, []);
});

test("外部のstopと動的公開を直列化し停止後にVMを再起動しない", (t) => {
  const { cli, name } = createCliFixture(t);
  const { result, calls, state } = cli("oauth · openai", "run", [], {
    previewPorts: [5173],
    stopDuringPublish: true,
  });
  assert.equal(result.status, 0, result.stderr);
  const publish = calls.findIndex((call) => call[1] === "publish");
  const externalStop = calls.findIndex((call, index) => index > publish && call[0] === "stop");
  assert.ok(externalStop > publish);
  assert.deepEqual(calls.at(-1), ["stop", name]);
  assert.deepEqual(state.ports, []);
  assert.equal(state.status, "stopped");
});
