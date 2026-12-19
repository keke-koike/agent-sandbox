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

function inside(path: string, project: string): boolean {
  const difference = relative(project, path);
  return difference !== ".." && !difference.startsWith(`..${sep}`) && !isAbsolute(difference);
}

// Resolve symlinks even when the final target does not exist. Process path
// components in order so that '..' following a symlink resolves correctly.
export function resolvePath(path: string): string {
  if (path === "~" || path.startsWith("~/")) {
    path = homedir() + path.slice(1);
  }
  if (!isAbsolute(path)) {
    path = `${process.cwd()}/${path}`;
  }
  const components = path.split(sep);
  let resolved: string = sep;
  let links = 0;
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
      if (++links > 40) {
        throw new Error(`Symlink loop: ${entry}`);
      }
      const target = readlinkSync(entry);
      if (isAbsolute(target)) {
        resolved = sep;
      }
      components.unshift(...target.split(sep));
    } else {
      // macOS realpath also supplies the filesystem’s canonical casing.
      resolved = realpathSync.native(entry);
    }
  }
  return resolved;
}

function requireInside(path: string, project: string): string {
  const resolved = resolvePath(path);
  if (!inside(resolved, project)) {
    throw new Error(`Reference outside the project: ${path} -> ${resolved}`);
  }
  return resolved;
}

function reference(directory: string, path: string): string {
  return isAbsolute(path) ? path : `${directory}/${path}`;
}

function checkGitDirectory(directory: string, project: string): void {
  const gitDirectory = requireInside(directory, project);
  if (!statSync(gitDirectory).isDirectory()) {
    throw new Error(`Missing Git management directory: ${gitDirectory}`);
  }
  let commonDirectory = gitDirectory;
  const commonFile = join(gitDirectory, "commondir");
  if (existsSync(commonFile)) {
    const content = readFileSync(requireInside(commonFile, project), "utf8").trim();
    commonDirectory = requireInside(reference(gitDirectory, content), project);
    if (!statSync(commonDirectory).isDirectory()) {
      throw new Error(`Missing Git common directory: ${commonDirectory}`);
    }
  }
  for (const location of new Set([gitDirectory, commonDirectory])) {
    const objects = join(location, "objects");
    const alternates = join(objects, "info", "alternates");
    if (existsSync(alternates)) {
      for (const line of readFileSync(requireInside(alternates, project), "utf8").split(/\r?\n/)) {
        if (line) {
          requireInside(reference(objects, line), project);
        }
      }
    }
  }
}

function checkGitEntry(path: string, project: string): void {
  const entry = requireInside(path, project);
  const metadata = statSync(entry);
  if (metadata.isDirectory()) {
    checkGitDirectory(entry, project);
  } else if (metadata.isFile()) {
    const content = readFileSync(entry, "utf8").trim();
    const prefix = "gitdir: ";
    if (!content.startsWith(prefix)) {
      throw new Error(`Unrecognized Git management file: ${entry}`);
    }
    checkGitDirectory(reference(dirname(entry), content.slice(prefix.length)), project);
  } else {
    throw new Error(`Invalid Git management entry: ${entry}`);
  }
}

export function validateProject(path: string): string {
  const project = resolvePath(path);
  const metadata = statSync(project);
  if (!metadata.isDirectory()) {
    throw new Error(`Not a directory: ${project}`);
  }
  if (/[:\n]/.test(project)) {
    throw new Error("Project path contains an sbx workspace delimiter");
  }

  const home = resolvePath(homedir());
  if (inside(home, project) || inside(REPOSITORY, project)) {
    throw new Error(`Project encloses protected directories: ${project}`);
  }
  const projects = join(REPOSITORY, "projects");
  if (inside(project, REPOSITORY) && (project === projects || !inside(project, projects))) {
    throw new Error(`Project is inside the sandbox management repository: ${project}`);
  }
  for (const name of [".ssh", ".codex", ".aws", ".docker", ".config", "Library"]) {
    if (inside(project, resolvePath(join(home, name)))) {
      throw new Error(`Project is inside a protected host directory: ${project}`);
    }
  }

  const directories = [project];
  const gitEntries: string[] = [];
  while (directories.length) {
    const directory = directories.pop()!;
    for (const name of readdirSync(directory)) {
      const entry = join(directory, name);
      const info = lstatSync(entry);
      if (info.isSymbolicLink()) {
        requireInside(entry, project);
        if (name === ".git") {
          throw new Error(`Symlinked Git management entry: ${entry}`);
        }
      } else if (info.dev !== metadata.dev) {
        throw new Error(`Nested filesystem: ${entry}`);
      } else if (info.isFile()) {
        if (info.nlink !== 1) {
          throw new Error(`Hard-linked file: ${entry}`);
        }
      } else if (info.isDirectory()) {
        directories.push(entry);
      } else {
        throw new Error(`Special file cannot be shared: ${entry}`);
      }
      if (name === ".git") {
        gitEntries.push(entry);
      }
    }
  }
  for (const entry of gitEntries) {
    checkGitEntry(entry, project);
  }
  return project;
}

export function profileName(project: string): string {
  return `agent-${createHash("sha256").update(project).digest("hex").slice(0, 32)}`;
}
