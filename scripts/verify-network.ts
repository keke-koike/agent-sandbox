import { randomUUID } from "node:crypto";
import { createSocket } from "node:dgram";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, get } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { Address4 } from "ip-address";
import {
  checkSbx,
  createSandbox,
  runGuest,
  guestCommandArgs,
  listSandboxNames,
  PRIVATE_NETWORKS,
  readSbx,
  sbx,
  spawnSbx,
} from "./sbx.ts";
import { resolvePath } from "./workspace.ts";

/**
 * UDP の connect で OS が選択した送信元 IP を取得する。パケットは送信しない。
 */
async function localAddressForRoute(family: "udp4" | "udp6", destination: string): Promise<string> {
  const socket = createSocket(family);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.connect(9, destination, resolve);
    });
    return socket.address().address;
  } finally {
    socket.close();
  }
}

/**
 * ホスト上に固有の応答を返す HTTP サービスを起動し、OS が割り当てたポートを返す。
 */
async function startHostTestService(
  marker: string,
  address: string,
): Promise<{ server: Server; port: number }> {
  const server = createServer((_request, response) => response.end(marker));
  server.listen(0, address);
  await once(server, "listening");
  const bound = server.address();
  if (!bound || typeof bound === "string") {
    throw new Error("Host service did not bind");
  }
  return { server, port: bound.port };
}

/**
 * ホスト側から検証用 HTTP サービスの応答を取得する。接続失敗やタイムアウトを検出する。
 */
async function readHttp(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = get(url, { agent: false, timeout: 5000 }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`Host service returned ${response.statusCode}`));
        return;
      }
      response.setEncoding("utf8");
      let body = "";
      response.on("data", (chunk) => {
        body += chunk;
      });
      response.on("end", () => resolve(body));
      response.on("error", reject);
    });
    request.on("timeout", () => request.destroy(new Error("Host service timed out")));
    request.on("error", reject);
  });
}

/**
 * VM 内で通信検証用のシェル処理を実行し、失敗や中断を呼び出し元へ伝える。
 */
async function runGuestProbe(
  signal: AbortSignal,
  name: string,
  script: string,
  ...args: string[]
): Promise<void> {
  const child = spawnSbx(guestCommandArgs(name, script, ...args), signal);
  const [status, exitSignal] = await once(child, "exit");
  if (status !== 0) {
    throw new Error(`Network probe failed: ${exitSignal ?? status}`);
  }
}

/**
 * 使い捨て VM でホストへの接続可否を検査する。拒否ルールの適用前後と公開レジストリへの接続を確認する。
 */
async function verifyHostAccess(signal: AbortSignal, name: string, marker: string): Promise<void> {
  const servers: Server[] = [];
  try {
    // 検証ごとに固有の応答を返す HTTP サービスを起動し、実際に接続できたか判定する。
    const loopback = await startHostTestService(marker, "127.0.0.1");
    servers.push(loopback.server);
    const hostIp = await localAddressForRoute("udp4", "192.0.2.1");
    const lan = await startHostTestService(marker, hostIp);
    servers.push(lan.server);
    const lanUrls = [`http://${hostIp}:${lan.port}/`];
    const hostAddressRules = [`${hostIp}/32`];
    let ipv6: string | undefined;
    try {
      ipv6 = await localAddressForRoute("udp6", "2001:db8::1");
    } catch {
      console.log("IPv6 host route unavailable; global IPv6 host access unverified");
    }
    if (ipv6) {
      const service = await startHostTestService(marker, ipv6);
      servers.push(service.server);
      lanUrls.push(`http://[${ipv6}]:${service.port}/`);
      hostAddressRules.push(`${ipv6}/128`);
    }
    // ホスト側から応答を確認し、サービス自体の障害による誤判定を防ぐ。
    for (const url of lanUrls) {
      if ((await readHttp(url)) !== marker) {
        throw new Error("Host LAN test service is unavailable");
      }
    }
    const hostAliasUrl = `http://host.docker.internal:${loopback.port}/`;
    // 拒否ルールの適用前に VM からホストに到達できることを確認する。
    sbx(["policy", "allow", "network", "--sandbox", name, "--protocol", "tcp,udp", "**"]);
    await runGuestProbe(
      signal,
      name,
      'test "$(curl -fsS --max-time 10 "$1")" = "$2"',
      hostAliasUrl,
      marker,
    );
    const addressRecords = readSbx([
      "exec",
      "--no-progress",
      name,
      "getent",
      "ahostsv4",
      "host.docker.internal",
    ]);
    if (!addressRecords) {
      throw new Error("Cannot resolve the synthetic host address");
    }
    // ホスト名の拒否に加え、名前解決で得た合成 IP への直接接続も拒否する。
    const syntheticIp = new Address4(addressRecords.split(/\s+/)[0]).correctForm();
    sbx([
      "policy",
      "deny",
      "network",
      "--sandbox",
      name,
      [...PRIVATE_NETWORKS, ...hostAddressRules, `${syntheticIp}/32`].join(","),
    ]);
    // 通常の curl とプロキシを迂回する curl の両方で拒否を確認する。
    // 公開レジストリへの接続も確認し、全通信の失敗を隔離成功と誤判定しない。
    await runGuestProbe(
      signal,
      name,
      `
      command -v curl >/dev/null
      for url in "$@"; do
        if curl -fsS --max-time 10 "$url" >/dev/null; then exit 1; fi
        if curl --noproxy '*' -fsS --max-time 10 "$url" >/dev/null; then exit 1; fi
      done
      curl -fsS --max-time 20 https://registry.npmjs.org/typescript >/dev/null
      curl -fsS --max-time 20 https://pypi.org/pypi/pip/json >/dev/null
    `,
      hostAliasUrl,
      `http://127.0.0.1:${loopback.port}/`,
      `http://${syntheticIp}:${loopback.port}/`,
      `http://[::ffff:${syntheticIp}]:${loopback.port}/`,
      `http://[::1]:${loopback.port}/`,
      ...lanUrls,
    );
    console.log("PASS: host control, denied HTTP paths, public registries");
  } finally {
    for (const server of servers) {
      server.close();
    }
  }
}

/**
 * 接続先 VM に検証用サービスを起動し、接続元 VM からの通信が拒否されることを確認する。
 */
async function verifyOtherVm(
  signal: AbortSignal,
  sourceName: string,
  targetName: string,
  workspace: string,
  marker: string,
): Promise<void> {
  writeFileSync(join(workspace, "fixture.txt"), marker);
  const port = "18765";
  // 接続先 VM では shell kit に含まれる Python で検証用 HTTP サービスを起動する。
  const server = spawnSbx([
    "exec",
    "--no-progress",
    targetName,
    "python3",
    "-m",
    "http.server",
    port,
    "--bind",
    "0.0.0.0",
    "--directory",
    workspace,
  ]);
  const completion = once(server, "exit");
  // サービス起動失敗が後で await される前に未処理の Promise rejection になるのを防ぐ。
  completion.catch(() => {});
  try {
    // 接続先 VM 内部でサービスの応答を確認してから、接続元 VM で拒否を検証する。
    await runGuestProbe(
      signal,
      targetName,
      `
      for i in 1 2 3 4 5 6 7 8 9 10; do
        if test "$(curl -fsS --max-time 2 "$1" 2>/dev/null)" = "$2"; then exit 0; fi
        sleep 1
      done
      exit 1
    `,
      `http://127.0.0.1:${port}/fixture.txt`,
      marker,
    );
    const address = readSbx([
      "exec",
      targetName,
      "python3",
      "-c",
      `import socket
with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
    sock.connect(("192.0.2.1", 9))
    print(sock.getsockname()[0])
`,
    ]);
    const ip = new Address4(address).correctForm();
    await runGuestProbe(
      signal,
      sourceName,
      `
      if curl -fsS --max-time 5 "$1" >/dev/null; then exit 1; fi
      if curl --noproxy '*' -fsS --max-time 5 "$1" >/dev/null; then exit 1; fi
    `,
      `http://${ip}:${port}/fixture.txt`,
    );
    console.log("PASS: controlled service in separate VM is inaccessible");
  } finally {
    server.kill();
    const timer = setTimeout(() => server.kill("SIGKILL"), 15000);
    try {
      await completion;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * 通信検証用の使い捨て sandbox を作成して処理を実行し、終了時に必ず削除を試みる。
 */
async function withDisposableSandbox(
  name: string,
  workspace: string,
  action: () => Promise<void>,
): Promise<void> {
  if (listSandboxNames().has(name)) {
    throw new Error(`Sandbox already exists: ${name}`);
  }
  createSandbox(name, "shell", workspace);
  try {
    await action();
  } finally {
    sbx(["rm", "--force", name]);
  }
}

/**
 * 独立した検証用 VM を準備し、ホストおよび別 VM への接続拒否を検証する。
 * 終了や中断時には検証用の VM と一時ディレクトリを片付ける。
 */
export async function verifyNetwork(): Promise<void> {
  checkSbx();
  const nonce = randomUUID().replaceAll("-", "");
  const sourceWorkspace = resolvePath(mkdtempSync(join(tmpdir(), "agent-network-probe-")));
  const targetWorkspace = resolvePath(mkdtempSync(join(tmpdir(), "agent-network-probe-")));
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error("Network verification interrupted"));
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  const sourceName = `agent-probe-${nonce}-a`;
  const targetName = `agent-probe-${nonce}-b`;
  try {
    await withDisposableSandbox(sourceName, sourceWorkspace, async () => {
      runGuest(sourceName, 'test -z "${SSH_AUTH_SOCK:-}"');
      await verifyHostAccess(controller.signal, sourceName, nonce);
      controller.signal.throwIfAborted();
      // 接続元 VM の拒否ルールを保持したまま一度停止し、別 VM の作成後に検証を続ける。
      sbx(["stop", sourceName]);
      await withDisposableSandbox(targetName, targetWorkspace, () =>
        verifyOtherVm(controller.signal, sourceName, targetName, targetWorkspace, nonce),
      );
    });
    controller.signal.throwIfAborted();
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    rmSync(sourceWorkspace, { recursive: true, force: true });
    rmSync(targetWorkspace, { recursive: true, force: true });
  }
}
