import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  linkSync,
  rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { profileName, resolvePath, validateProject } from "../scripts/project.ts";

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

test("同一の許可プロジェクトは別名で指定しても同じ専用プロファイルを使い、別のプロジェクトは区別する", (t) => {
  const { directory, project, outside } = fixture(t);
  const alias = join(directory, "alias");
  symlinkSync(project, alias);
  writeFileSync(join(project, "source"), "fixture");
  symlinkSync("source", join(project, "link"));
  symlinkSync("future-file", join(project, "dangling"));
  assert.equal(validateProject(alias), project);
  assert.equal(profileName(validateProject(alias)), profileName(project));
  const sameBasename = join(outside, "project with spaces");
  mkdirSync(sameBasename);
  assert.notEqual(profileName(validateProject(sameBasename)), profileName(project));
  const caseAlias = join(directory, "PROJECT WITH SPACES");
  if (existsSync(caseAlias)) {
    assert.equal(validateProject(caseAlias), project);
  }
});

test("共有範囲外へのシンボリックリンクとハードリンクを拒否する", (t) => {
  const { project, outside } = fixture(t);
  symlinkSync(outside, join(project, "external"));
  assert.throws(() => validateProject(project), /outside the project/);
  rmSync(join(project, "external"));
  symlinkSync(join(outside, "missing"), join(project, "dangling"));
  assert.throws(() => validateProject(project), /outside the project/);
  rmSync(join(project, "dangling"));
  writeFileSync(join(outside, "file"), "fixture");
  linkSync(join(outside, "file"), join(project, "hardlink"));
  assert.throws(() => validateProject(project), /Hard-linked/);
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
  assert.throws(() => validateProject(project), /outside the project/);
  writeFileSync(entry, "gitdir: git-data\n");
  assert.equal(validateProject(project), project);
  writeFileSync(join(git, "commondir"), outside);
  assert.throws(() => validateProject(project), /outside the project/);
  rmSync(join(git, "commondir"));
  const info = join(git, "objects", "info");
  mkdirSync(info, { recursive: true });
  writeFileSync(join(info, "alternates"), outside + "\n");
  assert.throws(() => validateProject(project), /outside the project/);
  rmSync(join(info, "alternates"));
  rmSync(entry);
  symlinkSync(git, entry);
  assert.throws(() => validateProject(project), /Symlinked Git/);
});

test("ホームディレクトリ、ルートディレクトリ、管理リポジトリの共有を拒否する", () => {
  for (const path of [homedir(), "/", new URL("..", import.meta.url).pathname]) {
    assert.throws(() => validateProject(path), /protected directories/);
  }
});
