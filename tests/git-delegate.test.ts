import assert from "node:assert/strict";
import { spawn, execFile } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  copyFileSync,
  chmodSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { serveGitRequests } from "../scripts/git-delegate.ts";
import { pushGitBundle } from "../scripts/git-repository.ts";
import { GIT_SOCKET_ENV, MAX_BUNDLE_BYTES, readGitMessages } from "../scripts/git-protocol.ts";

import { git, gitEnv } from "./fixtures/git.ts";

/** 送信元・送信先・代行役の作業領域を使い捨てのディレクトリに用意する。 */
function gitFixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "git-delegate-test-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = join(directory, "source");
  const remote = join(directory, "remote.git");
  const target = { remote, storage: join(directory, "host-storage") };
  git(directory, "init", "--template=", "-b", "main", source);
  git(directory, "init", "--template=", "--bare", remote);
  git(source, "config", "user.name", "Test");
  git(source, "config", "user.email", "test@example.com");
  git(source, "commit", "--allow-empty", "-m", "initial");
  return { directory, source, remote, target };
}

test("Git 代行役は同一リポジトリの新規ブランチと fast-forward push を許可する", async (t) => {
  const { directory, source, remote, target } = gitFixture(t);
  function request(branch: string) {
    const bundle = join(directory, "request.bundle");
    const ref = `refs/heads/${branch}`;
    git(source, "update-ref", ref, "HEAD");
    git(source, "bundle", "create", bundle, ref);
    return { repository: "example/one", branch, bundle: readFileSync(bundle).toString("base64") };
  }
  const initial = git(source, "rev-parse", "HEAD");
  await pushGitBundle(target, request("main"));
  assert.equal(git(remote, "rev-parse", "refs/heads/main"), initial);
  await pushGitBundle(target, request("work/feature"));
  assert.equal(git(remote, "rev-parse", "refs/heads/work/feature"), initial);
  git(source, "commit", "--allow-empty", "-m", "next");
  const next = git(source, "rev-parse", "HEAD");
  await pushGitBundle(target, request("work/feature"));
  assert.equal(git(remote, "rev-parse", "refs/heads/work/feature"), next);
  await assert.rejects(pushGitBundle(target, { ...request("main"), remote: "attacker" }));
  await assert.rejects(pushGitBundle(target, { ...request("main"), force: true }));
  await assert.rejects(pushGitBundle(target, { ...request("main"), branch: "" }));
  await assert.rejects(pushGitBundle(target, { ...request("main"), branch: "main:refs/tags/tag" }));
  await assert.rejects(pushGitBundle(target, { ...request("main"), branch: "unexpected" }));
  await assert.rejects(
    pushGitBundle(target, { repository: "example/one", branch: "main", bundle: "invalid base64!" }),
  );
  git(source, "reset", "--hard", initial);
  await assert.rejects(pushGitBundle(target, request("work/feature")));
  assert.equal(git(remote, "rev-parse", "refs/heads/work/feature"), next);
  assert.equal(git(remote, "tag", "--list"), "");
});

test("linked worktree の push が成功し、プロジェクト側の pre-push hook はホストで実行されない", async (t) => {
  const { directory, source, remote, target } = gitFixture(t);
  const worktree = join(directory, "worktree");
  // macOS の UNIX socket パス長制限に収める。
  const socket = join(directory, "s");
  // VM と同じく共有プロトコルを隣に置き、コマンド名のシンボリックリンクから実行する。
  const installDirectory = join(directory, "client");
  mkdirSync(installDirectory);
  for (const file of ["git-client.ts", "git-protocol.ts"]) {
    copyFileSync(join(import.meta.dirname, "../scripts", file), join(installDirectory, file));
  }
  chmodSync(join(installDirectory, "git-client.ts"), 0o755);
  const client = join(directory, "sandbox-git");
  symlinkSync(join(installDirectory, "git-client.ts"), client);
  git(source, "remote", "add", "origin", "https://github.com/example/one.git");
  git(source, "worktree", "add", "-b", "worktree/feature", worktree);
  const hooks = join(source, "hooks");
  const marker = join(directory, "hook-executed");
  mkdirSync(hooks);
  writeFileSync(join(hooks, "pre-push"), `#!/bin/sh\ntouch '${marker}'\nexit 1\n`, { mode: 0o755 });
  git(source, "config", "core.hooksPath", hooks);
  const abort = new AbortController();
  const bridge = spawn(client, ["bridge", socket], { stdio: "pipe", env: gitEnv });
  t.after(() => {
    abort.abort();
    bridge.kill();
  });
  const { done } = await serveGitRequests(new Map([["example/one", target]]), bridge, abort.signal);
  done.catch(() => {});
  try {
    for (const branch of ["worktree/feature", "worktree/another\u00a0"]) {
      if (branch !== "worktree/feature") {
        git(worktree, "switch", "-c", branch);
      }
      const result = await promisify(execFile)(client, ["push"], {
        cwd: worktree,
        env: { ...gitEnv, [GIT_SOCKET_ENV]: socket },
        timeout: 10_000,
      });
      assert.equal(result.stdout, `Pushed ${branch}\n`);
      assert.equal(
        git(remote, "rev-parse", `refs/heads/${branch}`),
        git(worktree, "rev-parse", "HEAD"),
      );
    }
    assert.equal(existsSync(marker), false);
  } finally {
    abort.abort();
    bridge.kill();
    await done;
  }
});

test("代行役の中断はゲストプロセスが終了するまで待たずに完了する", { timeout: 3000 }, async (t) => {
  const abort = new AbortController();
  const bridge = spawn(
    process.execPath,
    ["-e", "process.on('SIGTERM', () => {}); console.log('ready'); setInterval(() => {}, 1000)"],
    { stdio: "pipe" },
  );
  t.after(() => bridge.kill("SIGKILL"));
  const { done } = await serveGitRequests(new Map(), bridge, abort.signal);
  abort.abort();
  await done;
});

test("Git 代行役は許可リポジトリへ振り分け、許可外の送信先を拒否する", async (t) => {
  const { directory, source, remote, target } = gitFixture(t);
  const second = join(directory, "second.git");
  git(directory, "init", "--template=", "--bare", second);
  const bundlePath = join(directory, "request.bundle");
  git(source, "bundle", "create", bundlePath, "refs/heads/main");
  const bundle = readFileSync(bundlePath).toString("base64");
  const socket = join(directory, "s");
  const client = join(import.meta.dirname, "../scripts/git-client.ts");
  const child = spawn(process.execPath, [client, "bridge", socket], { stdio: "pipe" });
  const abort = new AbortController();
  t.after(() => {
    abort.abort();
    child.kill();
  });
  const { done } = await serveGitRequests(
    new Map([
      ["example/one", target],
      ["example/two", { ...target, remote: second }],
    ]),
    child,
    abort.signal,
  );
  done.catch(() => {});
  try {
    for (const [repository, destination] of [
      ["example/one", remote],
      ["example/two", second],
    ]) {
      git(source, "config", "remote.origin.url", `https://github.com/${repository}.git`);
      if (repository === "example/two") {
        git(source, "config", "remote.origin.pushurl", "git@github.com:example/two.git");
      }
      await promisify(execFile)(process.execPath, [client, "push"], {
        cwd: source,
        env: { ...gitEnv, [GIT_SOCKET_ENV]: socket },
        timeout: 10_000,
      });
      assert.equal(
        git(destination, "rev-parse", "refs/heads/main"),
        git(source, "rev-parse", "HEAD"),
      );
    }
    git(source, "config", "--add", "remote.origin.pushurl", "git@github.com:example/one.git");
    await assert.rejects(
      promisify(execFile)(process.execPath, [client, "push"], {
        cwd: source,
        env: { ...gitEnv, [GIT_SOCKET_ENV]: socket },
        timeout: 10_000,
      }),
      /Origin must have exactly one GitHub push URL/,
    );
    const { createConnection } = await import("node:net");
    for (const request of [
      { repository: "example/unknown", branch: "main", bundle },
      { repository: "https://github.com/example/one", branch: "main", bundle },
      { repository: "example/one", branch: "main", bundle, remote: second },
      { repository: "example/one", branch: "main", bundle, force: true },
    ]) {
      const connection = createConnection(socket);
      connection.write(`${JSON.stringify(request)}\n`);
      for await (const reply of readGitMessages(connection)) {
        assert.equal(JSON.parse(reply).ok, false);
      }
    }
  } finally {
    abort.abort();
    child.kill();
    await done;
  }
});

test("通信のチャンク境界にかかわらずメッセージを復元し、上限を超える入力を拒否する", async () => {
  const messages = Buffer.from('ready\n{"branch":"日本語"}\n');
  async function* split() {
    for (const byte of messages) {
      yield Buffer.from([byte]);
    }
  }
  const restored = [];
  for await (const message of readGitMessages(split())) {
    restored.push(message);
  }
  assert.deepEqual(restored, ["ready", '{"branch":"日本語"}']);
  async function* oversized() {
    const chunk = Buffer.alloc(1024 * 1024);
    for (let size = 0; size < MAX_BUNDLE_BYTES * 2; size += chunk.length) {
      yield chunk;
    }
  }
  await assert.rejects(readGitMessages(oversized()).next(), /too large/);
});

test("push の中断で Git が起動した送信先プロセスも停止する", { timeout: 10_000 }, async (t) => {
  const { directory, source, remote, target } = gitFixture(t);
  const marker = join(directory, "receiving");
  mkdirSync(join(remote, "hooks"));
  writeFileSync(
    join(remote, "hooks", "pre-receive"),
    `#!/bin/sh\nsleep 60 &\necho "$!" > '${marker}'\nwait\n`,
    { mode: 0o755 },
  );
  const bundle = join(directory, "request.bundle");
  git(source, "bundle", "create", bundle, "refs/heads/main");
  const controller = new AbortController();
  const push = pushGitBundle(
    target,
    { repository: "example/one", branch: "main", bundle: readFileSync(bundle).toString("base64") },
    controller.signal,
  );
  push.catch(() => {});
  try {
    for (let attempt = 0; attempt < 100 && !existsSync(marker); attempt++) {
      await delay(50);
    }
    assert.ok(existsSync(marker), "Git receive hook did not start");
    const pid = Number(readFileSync(marker, "utf8").trim());
    controller.abort();
    await assert.rejects(push);
    for (let attempt = 0; attempt < 100; attempt++) {
      try {
        process.kill(pid, 0);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") {
          break;
        }
        throw error;
      }
      await delay(20);
    }
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    assert.equal(git(remote, "for-each-ref", "refs/heads"), "");
  } finally {
    controller.abort();
    await push.catch(() => {});
  }
});
