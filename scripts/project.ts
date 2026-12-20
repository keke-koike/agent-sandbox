import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export const REPOSITORY = realpathSync.native(resolve(import.meta.dirname, ".."));
export const PROFILE_DIRECTORY = join(REPOSITORY, ".profiles");

/**
 * パスが指定ディレクトリ自身またはその配下にあるか判定する。兄弟ディレクトリとの前方一致は許容しない。
 */
function isWithinDirectory(path: string, directory: string): boolean {
  const relativePath = relative(directory, path);
  return relativePath !== ".." && !relativePath.startsWith(`..${sep}`) && !isAbsolute(relativePath);
}

/**
 * 存在しないファイルへのリンクも検査できるよう、パスを1要素ずつ解決する。
 * シンボリックリンクの直後の ".." はリンク先の親を指すため、先に path.resolve() しない。
 */
export function resolvePath(path: string): string {
  if (path === "~" || path.startsWith("~/")) {
    path = homedir() + path.slice(1);
  }
  if (!isAbsolute(path)) {
    path = `${process.cwd()}/${path}`;
  }
  const components = path.split(sep);
  let resolved: string = sep;
  let followedSymlinks = 0;
  while (components.length) {
    const component = components.shift()!;
    if (!component || component === ".") {
      continue;
    }
    if (component === "..") {
      resolved = dirname(resolved);
      continue;
    }
    const entry = join(resolved, component);
    let metadata;
    try {
      metadata = lstatSync(entry);
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        throw error;
      }
      resolved = entry;
      continue;
    }
    if (metadata.isSymbolicLink()) {
      followedSymlinks += 1;
      if (followedSymlinks > 40) {
        throw new Error(`Symlink loop: ${entry}`);
      }
      const target = readlinkSync(entry);
      if (isAbsolute(target)) {
        resolved = sep;
      }
      components.unshift(...target.split(sep));
    } else {
      // 大文字小文字を区別しない Mac のボリュームでも、同一ディレクトリを同じ表記に統一する。
      resolved = realpathSync.native(entry);
    }
  }
  return resolved;
}

/**
 * 実際の参照先を解決し、許可プロジェクトの共有範囲を越える参照を拒否する。
 */
function requireInside(path: string, project: string): string {
  const resolved = resolvePath(path);
  if (!isWithinDirectory(resolved, project)) {
    throw new Error(`Reference outside the project: ${path} -> ${resolved}`);
  }
  return resolved;
}

/**
 * Git 管理ファイルの相対パスを、その参照元ディレクトリからのパスに変換する。
 */
function referencePath(directory: string, path: string): string {
  // ".." を正規化する前にリンクを解決する必要があるため、ここでは文字列を組み立てるだけ。
  return isAbsolute(path) ? path : `${directory}/${path}`;
}

/**
 * Git の管理ディレクトリ、共通ディレクトリ、オブジェクトデータベースの参照先が共有範囲内か検査する。
 */
function checkGitDirectory(directory: string, project: string): void {
  const gitDirectory = requireInside(directory, project);
  if (!statSync(gitDirectory).isDirectory()) {
    throw new Error(`Missing Git management directory: ${gitDirectory}`);
  }
  let commonDirectory = gitDirectory;
  const commonFile = join(gitDirectory, "commondir");
  // Git worktree では共通の管理ディレクトリが commondir で指定されることがある。
  if (existsSync(commonFile)) {
    const content = readFileSync(requireInside(commonFile, project), "utf8").trim();
    commonDirectory = requireInside(referencePath(gitDirectory, content), project);
    if (!statSync(commonDirectory).isDirectory()) {
      throw new Error(`Missing Git common directory: ${commonDirectory}`);
    }
  }
  // alternates は別のオブジェクトデータベースを参照できるため、共有範囲内か検査する。
  for (const location of new Set([gitDirectory, commonDirectory])) {
    const objects = join(location, "objects");
    const alternates = join(objects, "info", "alternates");
    if (existsSync(alternates)) {
      for (const line of readFileSync(requireInside(alternates, project), "utf8").split(/\r?\n/)) {
        if (line) {
          requireInside(referencePath(objects, line), project);
        }
      }
    }
  }
}

/**
 * .git の形式を判定し、実際の Git 管理ディレクトリを検査する。
 */
function checkGitEntry(path: string, project: string): void {
  const entry = requireInside(path, project);
  const metadata = statSync(entry);
  if (metadata.isDirectory()) {
    checkGitDirectory(entry, project);
  } else if (metadata.isFile()) {
    // worktree や submodule の .git は、実際の管理ディレクトリを指すテキストファイル。
    const content = readFileSync(entry, "utf8").trim();
    const prefix = "gitdir: ";
    if (!content.startsWith(prefix)) {
      throw new Error(`Unrecognized Git management file: ${entry}`);
    }
    checkGitDirectory(referencePath(dirname(entry), content.slice(prefix.length)), project);
  } else {
    throw new Error(`Invalid Git management entry: ${entry}`);
  }
}

/**
 * 許可プロジェクトの実パスと共有可能性を検証し、専用プロファイルの識別に使う実パスを返す。
 */
export function validateProject(path: string): string {
  const project = resolvePath(path);
  const metadata = statSync(project);
  if (!metadata.isDirectory()) {
    throw new Error(`Not a directory: ${project}`);
  }
  checkProjectLocation(project);
  checkProjectContents(project, metadata.dev);
  return project;
}

/**
 * ホストの保護対象や管理リポジトリを共有しないよう、許可プロジェクトの配置を検査する。
 */
function checkProjectLocation(project: string): void {
  if (/[:\n]/.test(project)) {
    throw new Error("Project path contains an sbx workspace delimiter");
  }

  const home = resolvePath(homedir());
  if (isWithinDirectory(home, project) || isWithinDirectory(REPOSITORY, project)) {
    throw new Error(`Project encloses protected directories: ${project}`);
  }
  const projects = join(REPOSITORY, "projects");
  if (
    isWithinDirectory(project, REPOSITORY) &&
    (project === projects || !isWithinDirectory(project, projects))
  ) {
    throw new Error(`Project is inside the sandbox management repository: ${project}`);
  }
  for (const name of [".ssh", ".codex", ".aws", ".docker", ".config", "Library"]) {
    if (isWithinDirectory(project, resolvePath(join(home, name)))) {
      throw new Error(`Project is inside a protected host directory: ${project}`);
    }
  }
}

/**
 * ファイルの実体と Git の参照先を調べ、共有範囲外のデータや特殊ファイルが含まれないことを検査する。
 */
function checkProjectContents(project: string, projectDevice: number): void {
  const pendingDirectories = [project];
  const gitEntries: string[] = [];
  // lstat でリンク自体を検査し、シンボリックリンクをたどってディレクトリを再探索しない。
  while (pendingDirectories.length > 0) {
    const directory = pendingDirectories.pop()!;
    for (const name of readdirSync(directory)) {
      const entry = join(directory, name);
      const info = lstatSync(entry);
      if (info.isSymbolicLink()) {
        requireInside(entry, project);
        if (name === ".git") {
          throw new Error(`Symlinked Git management entry: ${entry}`);
        }
      } else if (info.dev !== projectDevice) {
        throw new Error(`Nested filesystem: ${entry}`);
      } else if (info.isFile()) {
        // 共有範囲外にも同じファイルの実体が存在する可能性があるため拒否する。
        if (info.nlink !== 1) {
          throw new Error(`Hard-linked file: ${entry}`);
        }
      } else if (info.isDirectory()) {
        pendingDirectories.push(entry);
      } else {
        throw new Error(`Special file cannot be shared: ${entry}`);
      }
      if (name === ".git") {
        gitEntries.push(entry);
      }
    }
  }
  // ファイルシステムの検査が済んでから .git の参照先を読み取る。
  for (const entry of gitEntries) {
    checkGitEntry(entry, project);
  }
}

/**
 * 正規化済みのプロジェクトパスから安定した専用プロファイル名を生成する。
 */
export function profileName(project: string): string {
  return `agent-${createHash("sha256").update(project).digest("hex").slice(0, 32)}`;
}
