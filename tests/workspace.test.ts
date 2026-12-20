import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, linkSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { resolvePath, validateWorkspaceDirectory } from "../scripts/sandbox/workspace.ts";

/**
 * プロジェクトと共有範囲外のディレクトリを作成し、テスト終了時に削除する。
 */
function fixture(t: TestContext) {
  const directory = resolvePath(mkdtempSync(join(tmpdir(), "agent-project-test-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const project = join(directory, "project with spaces");
  const outside = join(directory, "outside");
  mkdirSync(project);
  mkdirSync(outside);
  return { directory, project, outside };
}

test("共通 workspace は複数プロジェクトと内部リンクを許可し、ルートのリンクを拒否する", (t) => {
  const { directory, project } = fixture(t);
  const alias = join(directory, "alias");
  symlinkSync(project, alias);
  mkdirSync(join(project, "first"));
  mkdirSync(join(project, "second"));
  writeFileSync(join(project, "first", "source"), "fixture");
  symlinkSync("first/source", join(project, "link"));
  assert.equal(validateWorkspaceDirectory(project), project);
  assert.throws(() => validateWorkspaceDirectory(alias), /workspace.*directory/i);
});

test("共有範囲外へのシンボリックリンクとハードリンクを拒否する", (t) => {
  const { project, outside } = fixture(t);
  symlinkSync(outside, join(project, "external"));
  assert.throws(() => validateWorkspaceDirectory(project), /outside the workspace/);
  rmSync(join(project, "external"));
  symlinkSync(join(outside, "missing"), join(project, "dangling"));
  assert.throws(() => validateWorkspaceDirectory(project), /outside the workspace/);
  rmSync(join(project, "dangling"));
  writeFileSync(join(outside, "file"), "fixture");
  linkSync(join(outside, "file"), join(project, "hardlink"));
  assert.throws(() => validateWorkspaceDirectory(project), /Hard-linked/);
});

test("シンボリックリンクに続くパスはリンク先を基準に解決する", (t) => {
  const { directory, project, outside } = fixture(t);
  const nested = join(outside, "nested");
  mkdirSync(nested);
  symlinkSync(nested, join(project, "link"));

  assert.equal(resolvePath(`${project}/link/..`), outside);
  assert.equal(resolvePath(`${project}/link/../missing`), join(outside, "missing"));
  symlinkSync(`${project}/link/../missing`, join(directory, "alias"));
  assert.equal(resolvePath(join(directory, "alias")), join(outside, "missing"));
});

test("Git の管理データが許可プロジェクトの共有範囲外を参照する場合は拒否する", (t) => {
  const { project, outside } = fixture(t);
  const entry = join(project, ".git");
  const git = join(project, "git-data");
  mkdirSync(git);
  writeFileSync(entry, `gitdir: ${outside}\n`);
  assert.throws(() => validateWorkspaceDirectory(project), /outside the workspace/);
  writeFileSync(entry, "gitdir: git-data\n");
  assert.equal(validateWorkspaceDirectory(project), project);
  writeFileSync(join(git, "commondir"), outside);
  assert.throws(() => validateWorkspaceDirectory(project), /outside the workspace/);
  rmSync(join(git, "commondir"));
  const info = join(git, "objects", "info");
  mkdirSync(info, { recursive: true });
  writeFileSync(join(info, "alternates"), outside + "\n");
  assert.throws(() => validateWorkspaceDirectory(project), /outside the workspace/);
  rmSync(join(info, "alternates"));
  rmSync(entry);
  symlinkSync(git, entry);
  assert.throws(() => validateWorkspaceDirectory(project), /Symlinked Git/);
});

test("ホームディレクトリ、ルートディレクトリ、管理リポジトリの共有を拒否する", () => {
  for (const path of [homedir(), "/", new URL("..", import.meta.url).pathname]) {
    assert.throws(() => validateWorkspaceDirectory(resolvePath(path)), /protected directories/);
  }
});
