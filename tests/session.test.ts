import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  cpSync,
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
import { localNetworks } from "../scripts/network.ts";
import { profileName, REPOSITORY, resolvePath } from "../scripts/project.ts";

test("managed CLI refuses missing OAuth and cleans up sessions and ports", (t) => {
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
  writeFileSync(
    join(repository, ".profiles", `${name}.json`),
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

  function cli(auth: string, command: string, args: string[], changeNetwork = false) {
    writeFileSync(log, "");
    const result = spawnSync(join(repository, "sandbox.sh"), [command, project, ...args], {
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        TEST_LOG: log,
        TEST_NAME: name,
        TEST_PROJECT: project,
        TEST_AUTH: auth,
        ...(changeNetwork
          ? { NODE_OPTIONS: `--import=${preload}`, TEST_NETWORK_CHANGE: changedNetwork }
          : {}),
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
  const changed = cli("oauth · openai", "run", ["--port", "3000"], true);
  assert.equal(changed.result.status, 1, changed.result.stderr);
  assert.match(changed.result.stderr, /Host network changed/);
  assert.ok(changed.calls.some((call) => call[0] === "port" && call[1] === "unpublish"));
  assert.deepEqual(changed.calls.at(-1), ["stop", name]);
});
