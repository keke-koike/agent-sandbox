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

function fixture(t: TestContext) {
  const directory = resolvePath(mkdtempSync(join(tmpdir(), "agent-project-test-")));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const project = join(directory, "project with spaces");
  const outside = join(directory, "outside");
  mkdirSync(project);
  mkdirSync(outside);
  return { directory, project, outside };
}

test("project aliases use the same dedicated profile and different projects are distinct", (t) => {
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

test("sharing rejects symlink and hard-link escapes", (t) => {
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

test("Git management data must stay inside the shared project", (t) => {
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

test("home, filesystem root and management repository cannot be shared", () => {
  for (const path of [homedir(), "/", new URL("..", import.meta.url).pathname]) {
    assert.throws(() => validateProject(path), /protected directories/);
  }
});
