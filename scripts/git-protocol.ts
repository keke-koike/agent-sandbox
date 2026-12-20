export const GIT_SOCKET_ENV = "SANDBOX_GIT_SOCKET";
export const GIT_DELEGATE_READY = "ready";
export const MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
const MAX_REQUEST_BYTES = Math.ceil(MAX_BUNDLE_BYTES / 3) * 4 + 4096;

export type GitPushResponse = { ok: true } | { ok: false; message: string };

export function validateRepository(repository: string): string {
  if (
    !/^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/.test(repository) ||
    /\/\.{1,2}$/.test(repository)
  ) {
    throw new Error("Specify a GitHub repository as OWNER/REPO");
  }
  return repository.toLowerCase();
}

export function repositoryFromPushUrls(urls: readonly string[]): string {
  const match =
    urls.length === 1 &&
    /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)(.+)$/.exec(urls[0]);
  if (!match) {
    throw new Error("Origin must have exactly one GitHub push URL");
  }
  return validateRepository(match[1].replace(/\.git$/, ""));
}

export function encodePushRequest(repository: string, branch: string, bundle: Buffer): string {
  return JSON.stringify({ repository, branch, bundle: bundle.toString("base64") });
}

/** ホスト側でゲストが渡したリクエストの形式と容量を検証する。 */
export function decodePushRequest(request: unknown): {
  repository: string;
  branch: string;
  bundle: Buffer;
} {
  if (typeof request !== "object" || request === null || Array.isArray(request)) {
    throw new Error("Invalid Git push request");
  }
  const { repository, branch, bundle, ...extra } = request as Record<string, unknown>;
  if (
    Object.keys(extra).length ||
    typeof repository !== "string" ||
    typeof branch !== "string" ||
    typeof bundle !== "string" ||
    bundle.length > MAX_REQUEST_BYTES
  ) {
    throw new Error("Invalid Git push request");
  }
  const bytes = Buffer.from(bundle, "base64");
  if (!bytes.length || bytes.length > MAX_BUNDLE_BYTES || bytes.toString("base64") !== bundle) {
    throw new Error("Invalid Git bundle");
  }
  return { repository: validateRepository(repository), branch, bundle: bytes };
}

/** ホスト・ゲスト間の通信を改行で区切り、1件ごとのバイト数を制限する。 */
export async function* readGitMessages(
  stream: AsyncIterable<Buffer | string>,
): AsyncGenerator<string> {
  let parts: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const data = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
    let start = 0;
    while (start < data.length) {
      const newline = data.indexOf(10, start);
      const end = newline < 0 ? data.length : newline;
      const part = data.subarray(start, end);
      size += part.length;
      if (size > MAX_REQUEST_BYTES) {
        throw new Error("Git delegation request is too large");
      }
      parts.push(part);
      if (newline < 0) {
        break;
      }
      yield Buffer.concat(parts, size).toString("utf8");
      parts = [];
      size = 0;
      start = newline + 1;
    }
  }
}
