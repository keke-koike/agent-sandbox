import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  renameSync,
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
export const WORKSPACE_DIRECTORY = join(REPOSITORY, "workspace");
export const SANDBOX_NAME = "agent-workspace";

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
 * 実際の参照先を解決し、workspaceを越える参照を拒否する。
 */
function requireInside(path: string, workspace: string): string {
  const resolved = resolvePath(path);
  if (!isWithinDirectory(resolved, workspace)) {
    throw new Error(`Reference outside the workspace: ${path} -> ${resolved}`);
  }
  return resolved;
}

/**
 * Git 管理ファイルの相対パスを、その参照元ディレクトリからのパスに変換する。
 */
function referencePath(directory: string, path: string, relocating = false): string {
  if (relocating && isAbsolute(path)) {
    throw new Error(`Absolute reference prevents workspace migration: ${path}`);
  }
  // ".." を正規化する前にリンクを解決する必要があるため、ここでは文字列を組み立てるだけ。
  return isAbsolute(path) ? path : `${directory}/${path}`;
}

/** Git のローカル設定を include 展開なしで読み、作業ツリーの参照先を検査する。 */
function checkWorktreeConfig(
  file: string,
  gitDirectory: string,
  workspace: string,
  relocating: boolean,
): void {
  if (!existsSync(file)) {
    return;
  }
  const config = requireInside(file, workspace);
  let values: string;
  try {
    values = execFileSync(
      "/usr/bin/git",
      ["config", "--file", config, "--no-includes", "--null", "--get-all", "core.worktree"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch (error) {
    if ((error as { status?: number }).status === 1) {
      return;
    }
    throw new Error(`Cannot inspect Git worktree configuration: ${file}`);
  }
  for (const value of values.split("\0").slice(0, -1)) {
    requireInside(referencePath(gitDirectory, value, relocating), workspace);
  }
}

/**
 * Git の管理ディレクトリ、共通ディレクトリ、オブジェクトデータベースの参照先が共有範囲内か検査する。
 */
function checkGitDirectory(directory: string, workspace: string, relocating: boolean): void {
  const gitDirectory = requireInside(directory, workspace);
  if (!statSync(gitDirectory).isDirectory()) {
    throw new Error(`Missing Git management directory: ${gitDirectory}`);
  }
  let commonDirectory = gitDirectory;
  const commonFile = join(gitDirectory, "commondir");
  // Git worktree では共通の管理ディレクトリが commondir で指定されることがある。
  if (existsSync(commonFile)) {
    const content = readFileSync(requireInside(commonFile, workspace), "utf8").trim();
    commonDirectory = requireInside(referencePath(gitDirectory, content, relocating), workspace);
    if (!statSync(commonDirectory).isDirectory()) {
      throw new Error(`Missing Git common directory: ${commonDirectory}`);
    }
  }
  checkWorktreeConfig(join(commonDirectory, "config"), gitDirectory, workspace, relocating);
  checkWorktreeConfig(join(gitDirectory, "config.worktree"), gitDirectory, workspace, relocating);
  // linked worktree の管理ディレクトリには作業ツリーへの逆参照がある。
  const backReference = join(gitDirectory, "gitdir");
  if (existsSync(backReference)) {
    const content = readFileSync(requireInside(backReference, workspace), "utf8").trim();
    requireInside(referencePath(gitDirectory, content, relocating), workspace);
  }
  const worktrees = join(commonDirectory, "worktrees");
  if (existsSync(worktrees)) {
    for (const name of readdirSync(requireInside(worktrees, workspace))) {
      const location = join(worktrees, name);
      const file = join(location, "gitdir");
      if (existsSync(file)) {
        const content = readFileSync(requireInside(file, workspace), "utf8").trim();
        requireInside(referencePath(location, content, relocating), workspace);
      }
    }
  }
  // alternates は別のオブジェクトデータベースを参照できるため、共有範囲内か検査する。
  for (const location of new Set([gitDirectory, commonDirectory])) {
    const objects = join(location, "objects");
    const alternates = join(objects, "info", "alternates");
    if (existsSync(alternates)) {
      for (const line of readFileSync(requireInside(alternates, workspace), "utf8").split(
        /\r?\n/,
      )) {
        if (line) {
          requireInside(referencePath(objects, line, relocating), workspace);
        }
      }
    }
  }
}

/**
 * .git の形式を判定し、実際の Git 管理ディレクトリを検査する。
 */
function checkGitEntry(path: string, workspace: string, relocating: boolean): void {
  const entry = requireInside(path, workspace);
  const metadata = statSync(entry);
  if (metadata.isDirectory()) {
    checkGitDirectory(entry, workspace, relocating);
  } else if (metadata.isFile()) {
    // worktree や submodule の .git は、実際の管理ディレクトリを指すテキストファイル。
    const content = readFileSync(entry, "utf8").trim();
    const prefix = "gitdir: ";
    if (!content.startsWith(prefix)) {
      throw new Error(`Unrecognized Git management file: ${entry}`);
    }
    checkGitDirectory(
      referencePath(dirname(entry), content.slice(prefix.length), relocating),
      workspace,
      relocating,
    );
  } else {
    throw new Error(`Invalid Git management entry: ${entry}`);
  }
}

/**
 * 共有ディレクトリの通常ディレクトリ性と参照範囲を検証する。
 */
export function validateWorkspaceDirectory(path: string, relocating = false): string {
  const metadata = lstatSync(path);
  if (!metadata.isDirectory() || resolvePath(path) !== path) {
    throw new Error(`Workspace must be a regular directory: ${path}`);
  }
  const workspace = path;
  checkWorkspaceLocation(workspace);
  checkWorkspaceContents(workspace, metadata.dev, relocating);
  return workspace;
}

/**
 * ホストの保護対象や管理リポジトリを共有しないよう、workspace の配置を検査する。
 */
function checkWorkspaceLocation(workspace: string): void {
  if (/[:\n]/.test(workspace)) {
    throw new Error("Workspace path contains an sbx workspace delimiter");
  }

  const home = resolvePath(homedir());
  if (isWithinDirectory(home, workspace) || isWithinDirectory(REPOSITORY, workspace)) {
    throw new Error(`Workspace encloses protected directories: ${workspace}`);
  }
  for (const name of [".ssh", ".codex", ".aws", ".docker", ".config", "Library"]) {
    if (isWithinDirectory(workspace, resolvePath(join(home, name)))) {
      throw new Error(`Workspace is inside a protected host directory: ${workspace}`);
    }
  }
}

/**
 * ファイルの実体と Git の参照先を調べ、共有範囲外のデータや特殊ファイルが含まれないことを検査する。
 */
function checkWorkspaceContents(
  workspace: string,
  workspaceDevice: number,
  relocating: boolean,
): void {
  const pendingDirectories = [workspace];
  const gitEntries: string[] = [];
  // lstat でリンク自体を検査し、シンボリックリンクをたどってディレクトリを再探索しない。
  while (pendingDirectories.length > 0) {
    const directory = pendingDirectories.pop()!;
    for (const name of readdirSync(directory)) {
      const entry = join(directory, name);
      const info = lstatSync(entry);
      if (info.isSymbolicLink()) {
        if (relocating && isAbsolute(readlinkSync(entry))) {
          throw new Error(`Absolute reference prevents workspace migration: ${entry}`);
        }
        requireInside(entry, workspace);
        if (name === ".git") {
          throw new Error(`Symlinked Git management entry: ${entry}`);
        }
      } else if (info.dev !== workspaceDevice) {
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
    checkGitEntry(entry, workspace, relocating);
  }
}

/** 固定の共有範囲を検証する。 */
export function validateWorkspace(): string {
  return validateWorkspaceDirectory(WORKSPACE_DIRECTORY);
}

/** 旧共有範囲を安全に移行し、固定 workspace を準備する。VM 停止後に呼び出す。 */
export function prepareWorkspace(): string {
  const legacy = join(REPOSITORY, "projects");
  if (!lstatSync(legacy, { throwIfNoEntry: false })) {
    mkdirSync(WORKSPACE_DIRECTORY, { recursive: true, mode: 0o700 });
    return validateWorkspace();
  }

  validateWorkspaceDirectory(legacy, true);
  if (lstatSync(WORKSPACE_DIRECTORY, { throwIfNoEntry: false })) {
    validateWorkspace();
    if (readdirSync(WORKSPACE_DIRECTORY).length) {
      throw new Error(
        "Both projects and workspace contain data; move them manually before starting",
      );
    }
  }

  renameSync(legacy, WORKSPACE_DIRECTORY);
  try {
    return validateWorkspace();
  } catch (error) {
    renameSync(WORKSPACE_DIRECTORY, legacy);
    throw error;
  }
}
